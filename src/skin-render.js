import { parentPort, workerData } from 'node:worker_threads';
import gifenc from 'gifenc';
import { PNG } from 'pngjs';

const { GIFEncoder, quantize, applyPalette } = gifenc;
const width = 128;
const height = 144;
const background = [29, 39, 54, 255];
const slimPadding = [[50, 16, 4], [54, 20, 12], [42, 48, 4], [46, 52, 12]];

function isSlim(skin, model) {
  if (skin.height !== skin.width) return false;
  if (model === 'slim') return true;
  const scale = skin.width / 64;
  let black = true;
  let white = true;
  // The classic arm uses these texels in its opaque base layer; slim arms leave them unused.
  for (const [left, top, rows] of slimPadding) {
    for (let y = top * scale; y < (top + rows) * scale; y++) {
      for (let x = left * scale; x < (left + 2) * scale; x++) {
        const i = (y * skin.width + x) * 4;
        const [r, g, b, alpha] = skin.data.subarray(i, i + 4);
        if (alpha === 0) return true;
        black &&= alpha === 255 && r === 0 && g === 0 && b === 0;
        white &&= alpha === 255 && r === 255 && g === 255 && b === 255;
      }
    }
  }
  return model === 'auto' && (black || white);
}

// Coordinates are relative to the model's feet, with the front facing +Z.
function cuboid(x, y, z, w, h, d, u, v, grow = 0, mirrored = false, overlay = false) {
  const left = x - grow;
  const right = x + w + grow;
  const bottom = y - grow;
  const top = y + h + grow;
  const back = z - grow;
  const front = z + d + grow;
  const lbf = [left, bottom, front];
  const rbf = [right, bottom, front];
  const ltf = [left, top, front];
  const rtf = [right, top, front];
  const lbb = [left, bottom, back];
  const rbb = [right, bottom, back];
  const ltb = [left, top, back];
  const rtb = [right, top, back];
  const face = (points, uv, size, normal) => ({ points, uv, size, normal, mirrored, overlay });
  const leftUV = [mirrored ? u + d + w : u, v + d];
  const rightUV = [mirrored ? u : u + d + w, v + d];
  return [
    face([ltf, rtf, lbf], [u + d, v + d], [w, h], [0, 0, 1]),
    face([rtb, ltb, rbb], [u + 2 * d + w, v + d], [w, h], [0, 0, -1]),
    face([ltb, ltf, lbb], leftUV, [d, h], [-1, 0, 0]),
    face([rtf, rtb, rbf], rightUV, [d, h], [1, 0, 0]),
    face([ltb, rtb, ltf], [u + d, v], [w, d], [0, 1, 0]),
    face([lbf, rbf, lbb], [u + d + w, v], [w, d], [0, -1, 0]),
  ];
}

function skinFaces(slim, legacy) {
  const arm = slim && !legacy ? 3 : 4;
  const faces = [
    ...cuboid(-4, 24, -4, 8, 8, 8, 0, 0),
    ...cuboid(-4, 12, -2, 8, 12, 4, 16, 16),
    ...cuboid(-4 - arm, 12, -2, arm, 12, 4, 40, 16),
    ...cuboid(4, 12, -2, arm, 12, 4, legacy ? 40 : 32, legacy ? 16 : 48, 0, legacy),
    ...cuboid(-4, 0, -2, 4, 12, 4, 0, 16),
    ...cuboid(0, 0, -2, 4, 12, 4, legacy ? 0 : 16, legacy ? 16 : 48, 0, legacy),
    ...cuboid(-4, 24, -4, 8, 8, 8, 32, 0, 0.5, false, true),
  ];
  if (!legacy) faces.push(
    ...cuboid(-4, 12, -2, 8, 12, 4, 16, 32, 0.25, false, true),
    ...cuboid(-4 - arm, 12, -2, arm, 12, 4, 40, 32, 0.25, false, true),
    ...cuboid(4, 12, -2, arm, 12, 4, 48, 48, 0.25, false, true),
    ...cuboid(-4, 0, -2, 4, 12, 4, 0, 32, 0.25, false, true),
    ...cuboid(0, 0, -2, 4, 12, 4, 0, 48, 0.25, false, true),
  );
  return faces;
}

function paintFace(frame, depth, face, skin, scale, project, light) {
  const [a, b, c] = face.points.map(project);
  const ax = b[0] - a[0], ay = b[1] - a[1];
  const bx = c[0] - a[0], by = c[1] - a[1];
  const det = ax * by - ay * bx;
  if (Math.abs(det) < 0.0001) return;
  const [textureX, textureY] = face.uv;
  const [textureW, textureH] = face.size;
  const xs = [a[0], b[0], c[0], c[0] + ax];
  const ys = [a[1], b[1], c[1], c[1] + ay];
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(height, Math.ceil(Math.max(...ys))); y++) {
    for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(width, Math.ceil(Math.max(...xs))); x++) {
      const dx = x + 0.5 - a[0], dy = y + 0.5 - a[1];
      const u = (by * dx - bx * dy) / det;
      const v = (ax * dy - ay * dx) / det;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const z = a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]);
      const pixel = y * width + x;
      if (z <= depth[pixel]) continue;
      const sx = face.mirrored ? Math.ceil((textureX + (1 - u) * textureW) * scale) - 1
        : Math.floor((textureX + u * textureW) * scale);
      const sy = Math.floor((textureY + v * textureH) * scale);
      const src = (sy * skin.width + sx) * 4;
      const alpha = face.overlay ? skin.data[src + 3] / 255 : 1;
      if (!alpha) continue;
      const dst = pixel * 4;
      for (let i = 0; i < 3; i++) frame[dst + i] = Math.round(skin.data[src + i] * light * alpha + frame[dst + i] * (1 - alpha));
      depth[pixel] = z;
    }
  }
}

function pngSize(png) {
  if (png.length < 33 || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('Invalid texture PNG');
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  return [w, h];
}

function capeFaces(png) {
  if (!png) return [];
  try {
    const [w, h] = pngSize(png);
    if (!w || !h || w > 2048 || h > 2048) return [];
    const layout = [[64, 32], [22, 17], [46, 22]].find(([bw, bh]) => w * bh === h * bw);
    const texture = PNG.sync.read(png);
    const scale = layout ? w / layout[0] : 1;
    const angle = Math.PI / 18;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const rotate = ([x, y, z]) => [-x, y * cos + z * sin, y * sin - z * cos];
    const faces = cuboid(-5, -16, 0, 10, 16, 1, 0, 0, 0, false, true);
    // When no atlas layout matches, use the whole image as the design on both sides.
    const textured = layout ? faces : faces.slice(0, 2).map(face => ({ ...face, uv: [0, 0], size: [w, h] }));
    return textured.map(face => ({
      ...face, texture, scale, normal: rotate(face.normal),
      points: face.points.map(point => {
        const [x, y, z] = rotate(point);
        return [x, y + 24, z - 2.25];
      }),
    }));
  } catch {
    return [];
  }
}

export function renderSkin(png, model = 'auto', cape) {
  const [w, h] = pngSize(png);
  if (w < 64 || w > 512 || w % 64 || (h !== w && h * 2 !== w)) throw new Error('Unsupported skin size');
  const skin = PNG.sync.read(png);
  const faces = [...skinFaces(isSlim(skin, model), h !== w), ...capeFaces(cape)];
  const gif = GIFEncoder();
  const tilt = 0.14;
  const frames = 32;
  for (let index = 0; index < frames; index++) {
    const angle = 2 * Math.PI * index / frames;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const view = [sin * Math.cos(tilt), Math.sin(tilt), cos * Math.cos(tilt)];
    const project = ([x, y, z]) => {
      const side = x * cos - z * sin;
      const forward = x * sin + z * cos;
      const up = y - 16;
      return [width / 2 + 3.85 * side, height / 2 - 3.85 * (up * Math.cos(tilt) - forward * Math.sin(tilt)),
        up * Math.sin(tilt) + forward * Math.cos(tilt)];
    };
    const frame = new Uint8Array(width * height * 4);
    for (let pixel = 0; pixel < frame.length; pixel += 4) frame.set(background, pixel);
    const depth = new Float32Array(width * height).fill(-Infinity);
    for (const face of faces) {
      const [nx, ny, nz] = face.normal;
      if (nx * view[0] + ny * view[1] + nz * view[2] <= 1e-5) continue;
      const light = Math.abs(ny) > 0.9 ? 1 : 0.82 + 0.14 * Math.abs(nx * view[0] + nz * view[2]);
      paintFace(frame, depth, face, face.texture ?? skin, face.scale ?? w / 64, project, light);
    }
    const palette = quantize(frame, 256);
    gif.writeFrame(applyPalette(frame, palette), width, height, { palette, delay: 160, repeat: 0 });
  }
  gif.finish();
  return gif.bytes();
}

if (parentPort) {
  const { png, model, cape } = workerData;
  parentPort.postMessage(renderSkin(Buffer.from(png), model, cape && Buffer.from(cape)));
}
