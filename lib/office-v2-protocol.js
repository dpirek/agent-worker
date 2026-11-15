export const V2_STATES = new Set(['submitted', 'working', 'input_required', 'auth_required', 'completed', 'failed', 'cancelled', 'rejected']);
export const V2_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'rejected']);
export const V2_PAUSED = new Set(['input_required', 'auth_required']);
export const V2_LIMITS = { messageBytes: 2 * 1024 * 1024, inlineArtifactBytes: 1024 * 1024, partsBytes: 256 * 1024 };
export const validId = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
export const protocolError = (code, message) => Object.assign(new Error(message), { code });

export function validateV2Parts(parts, { limits = V2_LIMITS, output = false } = {}) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 100 || jsonBytes(parts) > limits.partsBytes) {
    throw protocolError('INVALID_PARTS', 'Parts must contain 1–100 entries within the negotiated size limit.');
  }
  for (const part of parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part) ||
        ['kind', 'mimeType', 'raw', 'url', 'file'].some(key => key in part) ||
        Number(Object.hasOwn(part, 'text')) + Number(Object.hasOwn(part, 'data')) !== 1 ||
        ('text' in part && typeof part.text !== 'string')) {
      throw protocolError('INVALID_PARTS', 'Office v2 parts must contain exactly one of text or data.');
    }
    if (part.filename !== undefined && (typeof part.filename !== 'string' || !part.filename || part.filename.length > 255 ||
        /[/\\\x00-\x1f]/.test(part.filename) || ['.', '..'].includes(part.filename))) {
      throw protocolError('INVALID_PARTS', 'Use a plain filename; nested files require an uploaded ZIP.');
    }
    if (part.mediaType !== undefined && (typeof part.mediaType !== 'string' || !part.mediaType)) throw protocolError('INVALID_PARTS', 'Invalid mediaType.');
    const media = part.mediaType || ('text' in part ? 'text/plain' : 'application/json');
    if (output && !media.startsWith('text/') && media !== 'application/json') throw protocolError('UNSUPPORTED_CONTENT', 'Inline output supports text/* and application/json.');
  }
}

export function validateV2Artifacts(artifacts, limits = V2_LIMITS) {
  if (!Array.isArray(artifacts) || artifacts.length > 100 || jsonBytes(artifacts) > limits.inlineArtifactBytes) {
    throw protocolError('LIMIT_EXCEEDED', 'Inline artifacts exceed the negotiated limit.');
  }
  const ids = new Set();
  for (const artifact of artifacts) {
    if (!artifact || !validId(artifact.artifactId) || ids.has(artifact.artifactId)) throw protocolError('INVALID_ARTIFACT', 'Artifact IDs must be unique nonempty strings.');
    ids.add(artifact.artifactId);
    if (artifact.name !== undefined && (typeof artifact.name !== 'string' || !artifact.name || artifact.name.length > 255 ||
        /[/\\\x00-\x1f]/.test(artifact.name) || ['.', '..'].includes(artifact.name))) {
      throw protocolError('INVALID_ARTIFACT', 'Artifact names must be plain filenames.');
    }
    validateV2Parts(artifact.parts, { limits, output: true });
  }
}
