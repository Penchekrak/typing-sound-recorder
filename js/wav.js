function writeString(view, offset, text) {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index));
  }
}

function readFourCC(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function deinterleave(interleaved, channels) {
  const frames = interleaved.length / channels;
  const channelMajor = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      channelMajor[channel][frame] = interleaved[frame * channels + channel];
    }
  }
  return channelMajor;
}

/**
 * Decode a WAV ArrayBuffer into channel-major float32 PCM.
 * Supports PCM16 and IEEE float32 (exam / web recorder format).
 */
export function decodeWav(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 12 || readFourCC(view, 0) !== "RIFF" || readFourCC(view, 8) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }

  let offset = 12;
  let audioFormat = null;
  let channels = null;
  let sampleRate = null;
  let bitsPerSample = null;
  let dataOffset = null;
  let dataBytes = null;

  while (offset + 8 <= view.byteLength) {
    const chunkId = readFourCC(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkData = offset + 8;
    if (chunkId === "fmt ") {
      audioFormat = view.getUint16(chunkData, true);
      channels = view.getUint16(chunkData + 2, true);
      sampleRate = view.getUint32(chunkData + 4, true);
      bitsPerSample = view.getUint16(chunkData + 14, true);
    } else if (chunkId === "data") {
      dataOffset = chunkData;
      dataBytes = chunkSize;
      break;
    }
    offset = chunkData + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat == null ||
    channels == null ||
    sampleRate == null ||
    bitsPerSample == null ||
    dataOffset == null ||
    dataBytes == null
  ) {
    throw new Error("WAV is missing fmt or data chunk");
  }
  if (channels < 1) {
    throw new Error("WAV has no channels");
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameBytes = channels * bytesPerSample;
  const frames = Math.floor(dataBytes / frameBytes);
  const interleaved = new Float32Array(frames * channels);

  if (audioFormat === 3 && bitsPerSample === 32) {
    for (let index = 0; index < interleaved.length; index += 1) {
      interleaved[index] = view.getFloat32(dataOffset + index * 4, true);
    }
  } else if (audioFormat === 1 && bitsPerSample === 16) {
    for (let index = 0; index < interleaved.length; index += 1) {
      interleaved[index] = view.getInt16(dataOffset + index * 2, true) / 32768;
    }
  } else if (audioFormat === 1 && bitsPerSample === 32) {
    for (let index = 0; index < interleaved.length; index += 1) {
      interleaved[index] = view.getInt32(dataOffset + index * 4, true) / 2147483648;
    }
  } else {
    throw new Error(
      `unsupported WAV format (audioFormat=${audioFormat}, bits=${bitsPerSample}); expected float32 or PCM16`,
    );
  }

  return {
    sampleRate,
    channels,
    frames,
    interleaved,
    channelMajor: deinterleave(interleaved, channels),
  };
}

export function encodeFloat32Wav(interleaved, channels, sampleRate) {
  if (channels !== 1) {
    throw new Error("Stored takes must be mono Float32 PCM.");
  }
  if (!(interleaved instanceof Float32Array)) {
    throw new TypeError("WAV input must be a Float32Array.");
  }
  const bytesPerSample = 4;
  const blockAlign = channels * bytesPerSample;
  const dataBytes = interleaved.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // IEEE float
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 32, true);
  writeString(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let index = 0; index < interleaved.length; index += 1) {
    view.setFloat32(offset, interleaved[index], true);
    offset += 4;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** Encode the canonical stored audio representation: native-rate mono Float32 WAV. */
export function encodeMonoFloat32Wav(samples, sampleRate) {
  return encodeFloat32Wav(samples, 1, sampleRate);
}

export async function sha256Hex(blob) {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
