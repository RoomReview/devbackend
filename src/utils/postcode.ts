export const normalizePostcodeCode = (code: string): string => {
  return code.trim().toUpperCase().replace(/\s+/g, '');
};

export const getPostcodePrefixCandidates = (prefix: string): string[] => {
  const compact = normalizePostcodeCode(prefix);
  const candidates = [compact];

  // Stored codes can be compact or contain a space after a two- to four-character outward code.
  for (const outwardLength of [2, 3, 4]) {
    const outward = compact.slice(0, outwardLength);
    const inwardPrefix = compact.slice(outwardLength);
    if (/^[A-Z]{1,2}\d[A-Z\d]?$/.test(outward) && /^\d[A-Z]{0,2}$/.test(inwardPrefix)) {
      candidates.push(`${outward} ${inwardPrefix}`);
    }
  }

  return candidates;
};

export const getPostcodeLookupCandidates = (code: string): string[] => {
  const trimmed = code.trim().toUpperCase();
  const normalized = normalizePostcodeCode(code);

  const candidates = [trimmed, normalized];

  if (normalized.length >= 5 && !trimmed.includes(' ')) {

    const spacedFormat = normalized.slice(0, -3) + ' ' + normalized.slice(-3);
    candidates.push(spacedFormat);
  }

  return Array.from(new Set(candidates));
};
