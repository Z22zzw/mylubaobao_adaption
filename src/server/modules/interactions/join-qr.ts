// QR Model 2, medium error correction, byte mode. Keep the smaller LAN symbol.
const versions = [
  { version: 4, data: [32, 32], parity: 18, alignment: [6, 26] },
  { version: 5, data: [43, 43], parity: 24, alignment: [6, 30] },
  { version: 6, data: [27, 27, 27, 27], parity: 16, alignment: [6, 34] },
  { version: 7, data: [31, 31, 31, 31], parity: 18, alignment: [6, 22, 38] },
  { version: 8, data: [38, 38, 39, 39], parity: 22, alignment: [6, 24, 42] },
  { version: 9, data: [36, 36, 36, 37, 37], parity: 22, alignment: [6, 26, 46] },
  { version: 10, data: [43, 43, 43, 43, 44], parity: 26, alignment: [6, 28, 50] },
  { version: 11, data: [50, 51, 51, 51, 51], parity: 30, alignment: [6, 30, 54] },
  { version: 12, data: [36, 36, 36, 36, 36, 36, 37, 37], parity: 22, alignment: [6, 32, 58] },
  { version: 13, data: [37, 37, 37, 37, 37, 37, 37, 37, 38], parity: 22, alignment: [6, 34, 62] },
] as const;

type Version = typeof versions[number];
const capacity = (version: Version) => version.data.reduce<number>((sum, size) => sum + size, 0);

function multiply(left: number, right: number) {
  let product = 0;
  while (right > 0) {
    if (right & 1) product ^= left;
    left = (left << 1) ^ (left & 0x80 ? 0x11d : 0);
    right >>= 1;
  }
  return product;
}

function parity(block: number[], length: number) {
  let polynomial = [1];
  let root = 1;
  for (let term = 0; term < length; term++) {
    const next = Array<number>(polynomial.length + 1).fill(0);
    polynomial.forEach((coefficient, index) => {
      next[index] ^= coefficient;
      next[index + 1] ^= multiply(coefficient, root);
    });
    polynomial = next;
    root = multiply(root, 2);
  }

  const remainder = [...block, ...Array<number>(length).fill(0)];
  for (let index = 0; index < block.length; index++) {
    const factor = remainder[index];
    polynomial.forEach((coefficient, offset) => {
      remainder[index + offset] ^= multiply(coefficient, factor);
    });
  }
  return remainder.slice(-length);
}

function codewords(payload: Buffer, version: Version) {
  const bits: number[] = [];
  function put(value: number, width: number) {
    for (let bit = width - 1; bit >= 0; bit--) bits.push((value >> bit) & 1);
  }
  put(0b0100, 4);
  put(payload.length, version.version < 10 ? 8 : 16);
  for (const byte of payload) put(byte, 8);
  put(0, 4);

  const bytes: number[] = [];
  for (let index = 0; index < bits.length; index += 8) {
    bytes.push(bits.slice(index, index + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  }
  let pad = 0xec;
  while (bytes.length < capacity(version)) {
    bytes.push(pad);
    pad = pad === 0xec ? 0x11 : 0xec;
  }
  let offset = 0;
  const blocks = version.data.map(length => {
    const block = bytes.slice(offset, offset + length);
    offset += length;
    return block;
  });
  const checks = blocks.map(block => parity(block, version.parity));
  const words: number[] = [];
  for (const parts of [blocks, checks]) {
    const longest = Math.max(...parts.map(part => part.length));
    for (let index = 0; index < longest; index++) {
      for (const part of parts) if (index < part.length) words.push(part[index]);
    }
  }
  return words;
}

function modules(words: number[], { version, alignment }: Version) {
  const side = 17 + version * 4;
  const grid = Array.from({ length: side }, () => Array<boolean | null>(side).fill(null));
  function set(x: number, y: number, black: boolean) {
    if (x >= 0 && x < side && y >= 0 && y < side) grid[y][x] = black;
  }

  for (let index = 0; index < side; index++) {
    set(index, 6, index % 2 === 0);
    set(6, index, index % 2 === 0);
  }
  for (const [x, y] of [[3, 3], [side - 4, 3], [3, side - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const radius = Math.max(Math.abs(dx), Math.abs(dy));
        set(x + dx, y + dy, radius !== 2 && radius !== 4);
      }
    }
  }
  const edge = side - 7;
  for (const x of alignment) {
    for (const y of alignment) {
      if ((x === 6 && y === 6) || (x === 6 && y === edge) || (x === edge && y === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  if (version >= 7) {
    let remainder: number = version;
    for (let bit = 0; bit < 12; bit++) remainder = (remainder << 1) ^ ((remainder >> 11) * 0x1f25);
    const encoded = (version << 12) | remainder;
    for (let bit = 0; bit < 18; bit++) {
      const high = side - 11 + bit % 3;
      const low = Math.floor(bit / 3);
      const black = !!(encoded & (1 << bit));
      set(high, low, black);
      set(low, high, black);
    }
  }

  // The precomputed BCH format word for error correction M and mask 0.
  const format = (bit: number) => Boolean((0x5412 >> bit) & 1);
  const formatPositions = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  formatPositions.forEach(([x, y], bit) => {
    set(x, y, format(bit));
    if (bit < 8) set(side - 1 - bit, 8, format(bit));
    else set(8, side - 15 + bit, format(bit));
  });
  set(8, side - 8, true);

  let bit = 0;
  let upwards = true;
  for (let right = side - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < side; row++) {
      const y = upwards ? side - 1 - row : row;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== null) continue;
        const value = (words[bit >> 3] ?? 0) >> (7 - bit % 8) & 1;
        set(x, y, Boolean(value) !== ((x + y) % 2 === 0));
        bit++;
      }
    }
    upwards = !upwards;
  }
  return grid;
}

export function renderJoinQr(invitation: string): string {
  const payload = Buffer.from(invitation, 'utf8');
  const version = versions.find(candidate => payload.length + (candidate.version < 10 ? 2 : 3) <= capacity(candidate));
  if (!version || !/^[\x20-\x7e]+$/.test(invitation)) throw new Error('二维码入口地址超出编码范围。');
  const grid = modules(codewords(payload, version), version);
  const size = grid.length + 8;
  const path = grid.flatMap((row, y) => row.flatMap((black, x) => black ? [`M${x + 4} ${y + 4}h1v1h-1z`] : [])).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}"/></svg>`;
}
