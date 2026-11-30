import { UserError } from './providers.js';

export async function telephoneWav(blob) {
  const input = new DataView(await blob.arrayBuffer());
  if (input.byteLength < 44 || input.getUint32(0) !== 0x52494646 || input.getUint32(8) !== 0x57415645) throw new UserError('The call recording was unavailable. Please say that again.');
  let rate, channels, bits, format, dataOffset, dataSize;
  for (let offset = 12; offset + 8 <= input.byteLength;) {
    const size = input.getUint32(offset + 4, true);
    if (offset + 8 + size > input.byteLength) break;
    const chunk = input.getUint32(offset);
    if (chunk === 0x666d7420) {
      format = input.getUint16(offset + 8, true);
      channels = input.getUint16(offset + 10, true);
      rate = input.getUint32(offset + 12, true);
      bits = input.getUint16(offset + 22, true);
    }
    if (chunk === 0x64617461) { dataOffset = offset + 8; dataSize = size; }
    offset += 8 + size + size % 2;
  }
  if (format !== 1 || bits !== 16 || !rate || !channels || dataOffset === undefined) throw new UserError('This call audio format could not be decoded. Please retry from the app.');
  const sampleCount = Math.floor(dataSize / (2 * channels));
  if (sampleCount / rate > 180) throw new UserError('Please keep each turn under three minutes.');
  const outputCount = Math.floor(sampleCount * 16000 / rate);
  const result = new ArrayBuffer(44 + outputCount * 2);
  const output = new DataView(result);
  const write = (offset, text) => [...text].forEach((c, i) => output.setUint8(offset + i, c.charCodeAt(0)));
  write(0, 'RIFF'); output.setUint32(4, result.byteLength - 8, true); write(8, 'WAVE'); write(12, 'fmt ');
  output.setUint32(16, 16, true); output.setUint16(20, 1, true); output.setUint16(22, 1, true);
  output.setUint32(24, 16000, true); output.setUint32(28, 32000, true); output.setUint16(32, 2, true); output.setUint16(34, 16, true);
  write(36, 'data'); output.setUint32(40, outputCount * 2, true);
  for (let i = 0; i < outputCount; i++) {
    const index = Math.min(sampleCount - 1, Math.floor(i * rate / 16000));
    let sample = 0;
    for (let channel = 0; channel < channels; channel++) sample += input.getInt16(dataOffset + (index * channels + channel) * 2, true);
    output.setInt16(44 + i * 2, sample / channels, true);
  }
  return new Blob([result], { type: 'audio/wav' });
}
