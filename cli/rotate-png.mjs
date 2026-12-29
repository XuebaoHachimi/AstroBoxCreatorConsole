import { execFile } from "node:child_process";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const maxDecoded = 64 * 1024 * 1024;
const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// PNG scanline filters work on individual bytes, including 16-bit samples.
function paeth(a, b, c) {
  const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - c - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function unfilter(data, stride, pixel) {
  const rows = Buffer.alloc(data.length - data.length / (stride + 1));
  for (let src = 0, i = 0; src < data.length;) {
    const kind = data[src++];
    if (kind > 4) throw new Error("PNG 行滤波器无效");
    for (let x = 0; x < stride; x++, i++) {
      const a = x < pixel ? 0 : rows[i - pixel];
      const b = i < stride ? 0 : rows[i - stride];
      const c = x < pixel || i < stride ? 0 : rows[i - stride - pixel];
      const prediction = kind === 0 ? 0 : kind === 1 ? a : kind === 2 ? b :
        kind === 3 ? (a + b) >>> 1 : paeth(a, b, c);
      rows[i] = data[src++] + prediction;
    }
  }
  return rows;
}

// For each output pixel, copy the complete source sample (no interpolation).
// Positive angles are clockwise in AtlasHub's top-left coordinate system.
function turn(rows, w, h, pixel, degrees) {
  const width = degrees === 180 ? w : h, height = degrees === 180 ? h : w;
  const stride = width * pixel;
  const data = Buffer.alloc((stride + 1) * height);
  let prev = Buffer.alloc(stride), line = Buffer.alloc(stride);
  for (let y = 0, dst = 0; y < height; y++) {
    data[dst++] = 4; // Use Paeth for reproducible compressed scanlines.
    for (let x = 0, i = 0; x < width; x++) {
      const sx = degrees === -90 ? w - 1 - y : degrees === 90 ? y : w - 1 - x;
      const sy = degrees === -90 ? x : degrees === 90 ? h - 1 - x : h - 1 - y;
      const src = (sy * w + sx) * pixel;
      for (let k = 0; k < pixel; k++, i++) {
        line[i] = rows[src + k];
        data[dst++] = line[i] - paeth(i < pixel ? 0 : line[i - pixel], prev[i], i < pixel ? 0 : prev[i - pixel]);
      }
    }
    [prev, line] = [line, prev];
  }
  return data;
}

function chunk(type, payload) {
  const data = Buffer.alloc(payload.length + 12);
  data.writeUInt32BE(payload.length);
  data.write(type, 4, 4, "ascii");
  payload.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

function rotatePng(bytes, width, height, degrees, pixel) {
  const header = Buffer.from(bytes.subarray(16, 29));
  const extras = [], parts = [];
  if (degrees !== 180) {
    header.writeUInt32BE(height);
    header.writeUInt32BE(width, 4);
  }
  // readArtwork has already checked the original signature, CRCs and dimensions.
  for (let i = 8; i + 12 <= bytes.length;) {
    const end = i + 8 + bytes.readUInt32BE(i);
    const type = bytes.toString("ascii", i + 4, i + 8);
    if (type === "IDAT") parts.push(bytes.subarray(i + 8, end));
    else if (type === "IEND") break;
    else if (type === "pHYs" && end - i === 17 && degrees !== 180) {
      const density = Buffer.from(bytes.subarray(i + 8, end));
      density.writeUInt32BE(bytes.readUInt32BE(i + 12));
      density.writeUInt32BE(bytes.readUInt32BE(i + 8), 4);
      extras.push(chunk(type, density));
    } else if (["PLTE", "tRNS", "iCCP", "gAMA", "sRGB", "cHRM", "sBIT", "bKGD", "pHYs", "cICP"].includes(type)) {
      extras.push(bytes.subarray(i, end + 4));
    } else if (type !== "IHDR" && /^[A-Z]/.test(type)) throw new Error("不支持的 PNG 关键区块 " + type);
    i = end + 4;
  }
  const stride = width * pixel, size = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: size });
  if (raw.length !== size) throw new Error("PNG 像素数据长度不符");
  const rotated = turn(unfilter(raw, stride, pixel), width, height, pixel, degrees);
  return Buffer.concat([bytes.subarray(0, 8), chunk("IHDR", header), ...extras,
    chunk("IDAT", deflateSync(rotated, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

// Nonstandard PNG layouts and already compressed JPEG/WebP are decoded once,
// then written to PNG. Only verified image bytes are passed via stdin.
async function alternate(bytes, format, degrees) {
  return new Promise((resolve, reject) => {
    const target = format === "png" && bytes[24] === 16 ? "png64:-" : "png32:-";
    const args = ["-limit", "thread", "1", "-limit", "memory", "128MiB", "-limit", "disk", "0",
      format + ":-", "-rotate", String(degrees), "+repage", "-orient", "TopLeft", "-define",
      "png:exclude-chunks=date,time,exif", target];
    const child = execFile("magick", args, { encoding: "buffer", timeout: 20_000, maxBuffer: maxDecoded },
      (error, stdout) => {
        if (error) reject(new Error(error.code === "ENOENT" ?
          "该截图的无损旋转需要 ImageMagick 7 的 magick 命令" : "截图解码或无损旋转失败"));
        else resolve(stdout);
      });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}

export async function rotateScreenshot(art, degrees) {
  if (![-90, 90, 180].includes(degrees)) throw new Error("截图角度必须是直角旋转");
  const { imageMeta: { format, animated }, file, width, height } = art;
  if (animated) throw new Error("不对动态截图执行静态旋转");
  if (width * height * 8 > maxDecoded) throw new Error("截图像素数过大，停止解码");
  const bytes = Buffer.from(await file.arrayBuffer());
  if (format === "png" && bytes[28] === 0 && [8, 16].includes(bytes[24])) {
    const pixel = channels[bytes[25]] * bytes[24] / 8;
    if (!pixel || bytes[26] || bytes[27]) throw new Error("PNG 像素格式无效");
    return rotatePng(bytes, width, height, degrees, pixel);
  }
  return alternate(bytes, format, degrees);
}
