import sharp from 'sharp';

// Keep full-page proportions, colored stamps and faint signatures. Strip image metadata.
export async function prepareDocumentImage(input, { compact = false } = {}) {
  const page = sharp(input).rotate()
    .resize({ width: 3300, height: 3300, fit: 'inside', withoutEnlargement: true });
  if (!compact) return page.jpeg({ quality:95, chromaSubsampling:'4:4:4' }).toBuffer();
  let smallest;
  for (const quality of [88, 80, 72]) {
    const output = await page.clone().jpeg({ quality, chromaSubsampling: '4:4:4' }).toBuffer();
    if (!smallest || output.length < smallest.length) smallest = output;
    if (smallest.length <= 350 * 1024) break;
  }
  return smallest;
}
