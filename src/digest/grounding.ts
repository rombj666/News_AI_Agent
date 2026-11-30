function numericClaims(text:string): string[] {
  const value = text.normalize('NFKC').replace(/\b\d{1,3}(?:,\d{3})+\b/g,number=>number.replace(/,/g,''));
  const numbers = value.match(/\d+(?:\.\d+)?/g) ?? [];
  const pairs = [...value.matchAll(/(\d+)\s*[-–—:]\s*(\d+)/g)].map(match=>match[1]+'-'+match[2]);
  return [...numbers,...pairs];
}

export function hasSupportedNumbers(text:string,evidence:string[]): boolean {
  const supplied = new Set(evidence.flatMap(numericClaims));
  return numericClaims(text).every(claim=>supplied.has(claim));
}
