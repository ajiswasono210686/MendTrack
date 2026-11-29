// Zero-build offline ISO/IEC 18004 QR Code SVG generator (Byte mode, EC Level M, Versions 1-10).

const ALIGNMENT_COORDS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

// [ecCodewordsPerBlock, group1Blocks, group1DataCodewords, group2Blocks, group2DataCodewords]
const VERSION_EC_M = {
  1: [10, 1, 16, 0, 0],
  2: [16, 1, 28, 0, 0],
  3: [26, 1, 44, 0, 0],
  4: [18, 2, 32, 0, 0],
  5: [24, 2, 43, 0, 0],
  6: [16, 4, 27, 0, 0],
  7: [18, 4, 31, 0, 0],
  8: [22, 2, 38, 2, 39],
  9: [22, 3, 36, 2, 37],
  10: [26, 4, 43, 1, 44],
};

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount], factor);
  }
  return rem;
}

function pushBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function selectVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const [, g1, d1, g2, d2] = VERSION_EC_M[v];
    const totalDataBytes = g1 * d1 + g2 * d2;
    const countBits = v >= 10 ? 16 : 8;
    const capacityBytes = Math.floor((totalDataBytes * 8 - 4 - countBits) / 8);
    if (byteLength <= capacityBytes) return v;
  }
  throw new Error('QR payload exceeds supported Version 10-M capacity.');
}

function buildCodewords(bytes, version) {
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_EC_M[version];
  const totalDataCodewords = g1Blocks * g1Data + g2Blocks * g2Data;
  const bits = [];

  // Mode indicator: 0100 (Byte)
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(bits, b, 8);

  const totalDataBits = totalDataCodewords * 8;
  const terminator = Math.min(4, totalDataBits - bits.length);
  pushBits(bits, 0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    dataCodewords.push(val);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataCodewords.length < totalDataCodewords) {
    dataCodewords.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const block = dataCodewords.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const block = dataCodewords.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecPerBlock));
  }

  const interleaved = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) {
      interleaved.push(block[i]);
    }
  }
  return interleaved;
}

function createMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));

  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunction[r][c] = 1;
  };

  // Finder patterns + 1-module white separators
  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = ALIGNMENT_COORDS[version] || [];
  for (const rCenter of centers) {
    for (const cCenter of centers) {
      if (isFunction[rCenter][cCenter]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info strips + fixed dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, false);
    if (i < 7) setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true);

  // Version info blocks for Version >= 7
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((vBits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }

  return { size, modules, isFunction };
}

function placeDataBits(size, modules, isFunction, codewords) {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let offset = 0; offset < 2; offset++) {
        const c = right - offset;
        if (isFunction[r][c]) continue;
        let dark = 0;
        if (bitIndex < totalBits) {
          const cw = codewords[bitIndex >>> 3];
          dark = (cw >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function writeFormatBits(size, modules, mask) {
  // EC Level M = 00
  const data = (0b00 << 3) | (mask & 7);
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i++) modules[8][i] = (bits >>> (14 - i)) & 1;
  modules[8][7] = (bits >>> 8) & 1;
  modules[8][8] = (bits >>> 7) & 1;
  modules[7][8] = (bits >>> 6) & 1;
  for (let i = 9; i < 15; i++) modules[14 - i][8] = (bits >>> (14 - i)) & 1;

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (bits >>> i) & 1;
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = (bits >>> (14 - i)) & 1;
}

function evaluatePenalty(size, modules) {
  let penalty = 0;

  // N1: adjacent same-color modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like 1:1:3:1:1 with 4-module light padding
  const matchesFinder = (arr, start) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let i = 0; i < 11; i++) {
      if (arr[start + i] !== p1[i]) m1 = false;
      if (arr[start + i] !== p2[i]) m2 = false;
      if (!m1 && !m2) return false;
    }
    return true;
  };
  const colBuf = new Uint8Array(size);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (matchesFinder(modules[r], c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
    for (let r = 0; r <= size - 11; r++) {
      if (matchesFinder(colBuf, r)) penalty += 40;
    }
  }

  // N4: dark/light balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const percent = (darkCount * 100) / (size * size);
  const steps = Math.floor(Math.abs(percent - 50) / 5);
  penalty += steps * 10;

  return penalty;
}

export function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const version = selectVersion(bytes.length);
  const codewords = buildCodewords(bytes, version);
  const { size, modules, isFunction } = createMatrix(version);
  placeDataBits(size, modules, isFunction, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestMatrix = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunction[r][c] && maskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    writeFormatBits(size, candidate, mask);
    const penalty = evaluatePenalty(size, candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  return { version, mask: bestMask, size, modules: bestMatrix };
}

export function renderQrSvg(text, options = {}) {
  const quietZone = Number.isInteger(options.quietZone) ? options.quietZone : 4;
  const label = String(options.ariaLabel || 'QR Code')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const { size, modules } = generateQrMatrix(text);
  const total = size + quietZone * 2;
  const pathParts = [];

  for (let r = 0; r < size; r++) {
    const y = r + quietZone;
    let c = 0;
    while (c < size) {
      if (!modules[r][c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && modules[r][c]) c++;
      const runWidth = c - start;
      pathParts.push(`M${start + quietZone},${y}h${runWidth}v1h-${runWidth}z`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#FFFFFF"/><path d="${pathParts.join('')}" fill="#000000"/></svg>`;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function loadImageSafe(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function truncateCanvasText(ctx, text, maxWidth) {
  const str = String(text || '').trim();
  if (!str) return '';
  if (ctx.measureText(str).width <= maxWidth) return str;
  let out = str;
  while (out.length > 1 && ctx.measureText(`${out}...`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}...`;
}

export function getQrTagPngFileName(ticketCode) {
  const safeCode = String(ticketCode || 'order')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'order';
  return `qr-ticket-${safeCode}.png`;
}

export async function renderQrTagCardCanvas(payload = {}) {
  const width = 900;
  const height = 1140;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const workshopName = String(payload.workshopName || 'MendTrack').trim();
  const workshopLogo = payload.workshopLogo || '';
  const badgeText = String(payload.badgeText || 'CUSTOMER QR TICKET').trim();
  const orderTypeLabel = String(payload.orderTypeLabel || '').trim();
  const ticketCode = String(payload.ticketCode || '').trim();
  const warrantyBadge = String(payload.warrantyBadge || '').trim();
  const customerLabel = String(payload.customerLabel || 'Customer').trim();
  const customerName = String(payload.customerName || '-').trim();
  const targetLabel = String(payload.targetLabel || 'Target completion').trim();
  const targetDate = String(payload.targetDate || '-').trim();
  const itemLines = Array.isArray(payload.itemLines) ? payload.itemLines.filter(Boolean).slice(0, 4) : [];
  const hintText = String(payload.hintText || '').trim();
  const portalUrl = String(payload.portalUrl || '').trim();
  const qrUrl = String(payload.qrUrl || ticketCode || 'MendTrack').trim();

  ctx.fillStyle = '#F5F2EB';
  ctx.fillRect(0, 0, width, height);

  const pad = 32;
  const cardX = pad;
  const cardY = pad;
  const cardW = width - pad * 2;
  const cardH = height - pad * 2;

  ctx.save();
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.fillStyle = '#FFFDF9';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#D8D1C4';
  ctx.stroke();
  ctx.clip();

  const headH = 132;
  ctx.fillStyle = '#18253E';
  ctx.fillRect(cardX, cardY, cardW, headH);

  ctx.save();
  ctx.strokeStyle = '#9E4316';
  ctx.lineWidth = 4;
  ctx.setLineDash([14, 10]);
  ctx.beginPath();
  ctx.moveTo(cardX, cardY + headH);
  ctx.lineTo(cardX + cardW, cardY + headH);
  ctx.stroke();
  ctx.restore();

  const logoBoxX = cardX + 36;
  const logoBoxY = cardY + 34;
  const logoSize = 64;
  const img = await loadImageSafe(workshopLogo);
  if (img) {
    try {
      ctx.save();
      drawRoundedRect(ctx, logoBoxX, logoBoxY, logoSize, logoSize, 14);
      ctx.fillStyle = '#FFFDF9';
      ctx.fill();
      ctx.clip();
      const scale = Math.min((logoSize - 10) / img.width, (logoSize - 10) / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.drawImage(img, logoBoxX + (logoSize - dw) / 2, logoBoxY + (logoSize - dh) / 2, dw, dh);
      ctx.restore();
    } catch (_) {
      drawRoundedRect(ctx, logoBoxX, logoBoxY, logoSize, logoSize, 14);
      ctx.fillStyle = '#9E4316';
      ctx.fill();
      ctx.fillStyle = '#FFFDF9';
      ctx.font = '800 28px "Plus Jakarta Sans", Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(workshopName.slice(0, 2).toUpperCase(), logoBoxX + logoSize / 2, logoBoxY + logoSize / 2 + 1);
    }
  } else {
    drawRoundedRect(ctx, logoBoxX, logoBoxY, logoSize, logoSize, 14);
    ctx.fillStyle = '#9E4316';
    ctx.fill();
    ctx.fillStyle = '#FFFDF9';
    ctx.font = '800 28px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(workshopName.slice(0, 2).toUpperCase(), logoBoxX + logoSize / 2, logoBoxY + logoSize / 2 + 1);
  }

  let typePillW = 0;
  if (orderTypeLabel) {
    ctx.font = '700 17px "Plus Jakarta Sans", Arial, sans-serif';
    typePillW = Math.min(200, Math.ceil(ctx.measureText(orderTypeLabel).width) + 34);
    const pillX = cardX + cardW - 36 - typePillW;
    const pillY = cardY + 46;
    drawRoundedRect(ctx, pillX, pillY, typePillW, 40, 20);
    ctx.fillStyle = '#253759';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 253, 249, 0.25)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#FFFDF9';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(truncateCanvasText(ctx, orderTypeLabel, typePillW - 20), pillX + typePillW / 2, pillY + 21);
  }

  const titleMaxW = cardW - 36 - logoSize - 22 - 36 - (typePillW ? typePillW + 18 : 0);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#FFFDF9';
  ctx.font = '800 32px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText(truncateCanvasText(ctx, workshopName, titleMaxW), logoBoxX + logoSize + 20, cardY + 64);

  ctx.fillStyle = '#ECE7DC';
  ctx.font = '700 16px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText(truncateCanvasText(ctx, badgeText.toUpperCase(), titleMaxW), logoBoxX + logoSize + 20, cardY + 95);

  const qrBoxSize = 440;
  const qrBoxX = Math.round((width - qrBoxSize) / 2);
  const qrBoxY = cardY + headH + 34;

  drawRoundedRect(ctx, qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 20);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#D8D1C4';
  ctx.stroke();

  const { size, modules } = generateQrMatrix(qrUrl);
  const quietZone = 4;
  const totalModules = size + quietZone * 2;
  const cellSize = Math.max(4, Math.floor((qrBoxSize - 36) / totalModules));
  const qrDrawSize = cellSize * totalModules;
  const qrOriginX = qrBoxX + Math.floor((qrBoxSize - qrDrawSize) / 2);
  const qrOriginY = qrBoxY + Math.floor((qrBoxSize - qrDrawSize) / 2);

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(qrOriginX, qrOriginY, qrDrawSize, qrDrawSize);
  ctx.fillStyle = '#000000';
  for (let r = 0; r < size; r++) {
    const y = qrOriginY + (r + quietZone) * cellSize;
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        ctx.fillRect(qrOriginX + (c + quietZone) * cellSize, y, cellSize, cellSize);
      }
    }
  }

  const codeRowY = qrBoxY + qrBoxSize + 22;
  const codePillH = 62;
  ctx.font = '700 32px "IBM Plex Mono", Consolas, monospace';
  const codeTextW = ctx.measureText(ticketCode).width;
  const codePillW = Math.min(cardW - 88, Math.max(260, Math.ceil(codeTextW) + 56));

  let warrantyW = 0;
  if (warrantyBadge) {
    ctx.font = '700 18px "Plus Jakarta Sans", Arial, sans-serif';
    warrantyW = Math.min(210, Math.ceil(ctx.measureText(warrantyBadge).width) + 34);
  }
  const rowGap = warrantyW ? 14 : 0;
  const totalRowW = codePillW + rowGap + warrantyW;
  const codePillX = Math.round((width - totalRowW) / 2);

  drawRoundedRect(ctx, codePillX, codeRowY, codePillW, codePillH, 12);
  ctx.fillStyle = '#18253E';
  ctx.fill();
  ctx.fillStyle = '#FFFDF9';
  ctx.font = '700 32px "IBM Plex Mono", Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(truncateCanvasText(ctx, ticketCode, codePillW - 28), codePillX + codePillW / 2, codeRowY + codePillH / 2 + 1);

  if (warrantyBadge && warrantyW > 0) {
    const wX = codePillX + codePillW + rowGap;
    drawRoundedRect(ctx, wX, codeRowY + 8, warrantyW, codePillH - 16, 10);
    ctx.fillStyle = '#115E59';
    ctx.fill();
    ctx.fillStyle = '#CCFBF1';
    ctx.font = '700 18px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(truncateCanvasText(ctx, warrantyBadge, warrantyW - 18), wX + warrantyW / 2, codeRowY + codePillH / 2 + 1);
  }

  const infoX = cardX + 40;
  const infoY = codeRowY + codePillH + 24;
  const infoW = cardW - 80;
  const footerH = 92;
  const footerY = cardY + cardH - footerH;
  const infoH = Math.max(170, footerY - infoY - 20);

  drawRoundedRect(ctx, infoX, infoY, infoW, infoH, 16);
  ctx.fillStyle = '#F5F2EB';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#D8D1C4';
  ctx.stroke();

  const colGap = 24;
  const leftColW = Math.floor((infoW - 56 - colGap) * 0.56);
  const rightColX = infoX + 28 + leftColW + colGap;
  const rightColW = infoW - 56 - leftColW - colGap;

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#4A5568';
  ctx.font = '700 15px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText(customerLabel.toUpperCase(), infoX + 28, infoY + 34);
  ctx.fillText(targetLabel.toUpperCase(), rightColX, infoY + 34);

  ctx.fillStyle = '#18253E';
  ctx.font = '700 25px "Plus Jakarta Sans", Arial, sans-serif';
  ctx.fillText(truncateCanvasText(ctx, customerName, leftColW), infoX + 28, infoY + 68);

  ctx.font = '700 23px "IBM Plex Mono", Consolas, monospace';
  ctx.fillText(truncateCanvasText(ctx, targetDate, rightColW), rightColX, infoY + 68);

  if (itemLines.length > 0) {
    const divY = infoY + 90;
    ctx.save();
    ctx.strokeStyle = '#D8D1C4';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(infoX + 24, divY);
    ctx.lineTo(infoX + infoW - 24, divY);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#18253E';
    ctx.font = '600 19px "Plus Jakarta Sans", Arial, sans-serif';
    itemLines.forEach((line, idx) => {
      const y = divY + 34 + idx * 32;
      if (y <= infoY + infoH - 14) {
        ctx.fillText(truncateCanvasText(ctx, line, infoW - 56), infoX + 28, y);
      }
    });
  }

  ctx.fillStyle = '#F5F2EB';
  ctx.fillRect(cardX, footerY, cardW, footerH);

  ctx.save();
  ctx.strokeStyle = '#D8D1C4';
  ctx.lineWidth = 2;
  ctx.setLineDash([10, 8]);
  ctx.beginPath();
  ctx.moveTo(cardX, footerY);
  ctx.lineTo(cardX + cardW, footerY);
  ctx.stroke();
  ctx.restore();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  if (hintText && portalUrl) {
    ctx.fillStyle = '#18253E';
    ctx.font = '600 18px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(truncateCanvasText(ctx, hintText, cardW - 64), width / 2, footerY + 38);

    ctx.fillStyle = '#4A5568';
    ctx.font = '600 16px "IBM Plex Mono", Consolas, monospace';
    ctx.fillText(truncateCanvasText(ctx, portalUrl, cardW - 64), width / 2, footerY + 68);
  } else {
    ctx.fillStyle = '#18253E';
    ctx.font = '600 19px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.fillText(truncateCanvasText(ctx, hintText || portalUrl, cardW - 64), width / 2, footerY + 52);
  }

  ctx.restore();
  return canvas;
}

export async function renderQrTagCardPngBlob(payload = {}) {
  const canvas = await renderQrTagCardCanvas(payload);
  const fileName = getQrTagPngFileName(payload.ticketCode);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Failed to render QR tag PNG'));
    }, 'image/png');
  });
  let file = null;
  if (typeof File === 'function') {
    try {
      file = new File([blob], fileName, { type: 'image/png' });
    } catch (_) {
      file = null;
    }
  }
  return { blob, file, fileName };
}

export async function downloadQrTagCardPng(payload = {}) {
  const { blob, fileName } = await renderQrTagCardPngBlob(payload);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return fileName;
}
