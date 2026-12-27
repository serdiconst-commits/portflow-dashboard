// Preserve color, full-page framing and a resolution floor for small print.
const target = 350 * 1024;
const profiles = [[2400,0.86],[2100,0.80],[1800,0.74],[1600,0.68]];
export async function optimizeDriverPhoto(file) {
  if (file.size <= target || !/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type)) return file;
  const image = new Image();
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  let smallest = file;
  try {
    image.src = url;
    await image.decode();
    const {naturalWidth:w,naturalHeight:h} = image;
    if (!w || !h) return file;
    const ctx = canvas.getContext('2d');
    for (const [limit,quality] of profiles) {
      const scale = Math.min(1,limit/Math.max(w,h));
      canvas.width = Math.round(w*scale);
      canvas.height = Math.round(h*scale);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image,0,0,canvas.width,canvas.height);
      const blob = await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',quality));
      if (blob?.size && blob.size < smallest.size) smallest = blob;
      if (smallest.size <= target) break;
    }
    if (smallest === file) return file;
    return new File([smallest],file.name.replace(/\.[^.]*$/,'')+'.jpg',
      {type:'image/jpeg',lastModified:file.lastModified});
  } catch {
    // Keep unsupported formats available for the existing server conversion.
    return file;
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

export const scanSize = files => Math.ceil(files.reduce((n,f)=>n+f.size,0)/1024)+' KB';

export async function prepareScannerPages(preview) {
  const files = [];
  for (const [i,data] of preview.dataUrls.entries()) {
    const blob = await (await fetch(data)).blob();
    const file = new File([blob],preview.fileNames?.[i] || `driver-scan-${preview.loadId}-${i+1}.jpg`,
      {type:blob.type || 'image/jpeg'});
    files.push(await optimizeDriverPhoto(file));
  }
  return files;
}
