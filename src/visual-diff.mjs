import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { findSystemBrowserExe } from "./browser-env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const DIFFS_DIR = path.join(PROJECT_ROOT, "bug-packs", "visual-diffs");

/**
 * Zero-dependency pixel-by-pixel PNG Visual Diff using installed Chrome/Edge/Chromium canvas.
 * Outputs exact diff percentage, changed pixels count, bounding box, and a red-highlighted diff PNG.
 */
export async function compareScreenshots(
  beforePath,
  afterPath,
  { outputPath = null, threshold = 24 } = {}
) {
  if (!fs.existsSync(beforePath)) {
    throw new Error(`ملف الصورة الأولى غير موجود: ${beforePath}`);
  }
  if (!fs.existsSync(afterPath)) {
    throw new Error(`ملف الصورة الثانية غير موجود: ${afterPath}`);
  }

  const exe = findSystemBrowserExe();
  if (!exe) {
    throw new Error("لم يتم العثور على Chrome أو Edge لتشغيل المقارنة البصرية.");
  }

  const beforeB64 = "data:image/png;base64," + fs.readFileSync(beforePath).toString("base64");
  const afterB64 = "data:image/png;base64," + fs.readFileSync(afterPath).toString("base64");

  const browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: ["--no-first-run", "--no-default-browser-check"],
  });

  try {
    const page = await browser.newPage();
    const result = await page.evaluate(
      async ({ imgAData, imgBData, diffThreshold }) => {
        function loadImg(src) {
          return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("Failed to decode PNG image"));
            img.src = src;
          });
        }

        const [imgA, imgB] = await Promise.all([loadImg(imgAData), loadImg(imgBData)]);
        const width = Math.max(imgA.width, imgB.width);
        const height = Math.max(imgA.height, imgB.height);

        const canvasA = document.createElement("canvas");
        canvasA.width = width;
        canvasA.height = height;
        const ctxA = canvasA.getContext("2d");
        ctxA.drawImage(imgA, 0, 0);

        const canvasB = document.createElement("canvas");
        canvasB.width = width;
        canvasB.height = height;
        const ctxB = canvasB.getContext("2d");
        ctxB.drawImage(imgB, 0, 0);

        const dataA = ctxA.getImageData(0, 0, width, height).data;
        const dataB = ctxB.getImageData(0, 0, width, height).data;

        const outCanvas = document.createElement("canvas");
        outCanvas.width = width;
        outCanvas.height = height;
        const outCtx = outCanvas.getContext("2d");
        const outImg = outCtx.createImageData(width, height);
        const out = outImg.data;

        let changedPixels = 0;
        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;

        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const dr = Math.abs(dataA[i] - dataB[i]);
            const dg = Math.abs(dataA[i + 1] - dataB[i + 1]);
            const db = Math.abs(dataA[i + 2] - dataB[i + 2]);
            const da = Math.abs(dataA[i + 3] - dataB[i + 3]);

            if (dr > diffThreshold || dg > diffThreshold || db > diffThreshold || da > diffThreshold) {
              changedPixels += 1;
              if (x < minX) minX = x;
              if (y < minY) minY = y;
              if (x > maxX) maxX = x;
              if (y > maxY) maxY = y;
              // Bright red highlight for changed pixels
              out[i] = 255;
              out[i + 1] = 48;
              out[i + 2] = 64;
              out[i + 3] = 255;
            } else {
              // Desaturated faded background for unchanged regions
              const gray = Math.round((dataB[i] + dataB[i + 1] + dataB[i + 2]) / 3);
              const faded = Math.round(gray * 0.45 + 140);
              out[i] = faded;
              out[i + 1] = faded;
              out[i + 2] = faded;
              out[i + 3] = 255;
            }
          }
        }

        outCtx.putImageData(outImg, 0, 0);
        const totalPixels = width * height;
        const diffPercent = totalPixels > 0 ? Number(((changedPixels / totalPixels) * 100).toFixed(3)) : 0;

        return {
          width,
          height,
          dimensionsChanged: imgA.width !== imgB.width || imgA.height !== imgB.height,
          beforeSize: { width: imgA.width, height: imgA.height },
          afterSize: { width: imgB.width, height: imgB.height },
          totalPixels,
          changedPixels,
          diffPercent,
          diffBoundingBox:
            changedPixels > 0
              ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
              : null,
          diffPngBase64: outCanvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, ""),
        };
      },
      { imgAData: beforeB64, imgBData: afterB64, diffThreshold: threshold }
    );

    fs.mkdirSync(DIFFS_DIR, { recursive: true });
    const finalPath =
      outputPath || path.join(DIFFS_DIR, `diff-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    fs.writeFileSync(finalPath, Buffer.from(result.diffPngBase64, "base64"));

    const { diffPngBase64, ...metrics } = result;
    return {
      beforePath,
      afterPath,
      diffImagePath: finalPath,
      threshold,
      identical: metrics.changedPixels === 0,
      ...metrics,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
