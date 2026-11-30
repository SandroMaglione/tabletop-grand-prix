/** A lap's ghost poses as one line of text that differs if any number differs in any bit (as `scripts/verify-engines.ts` compares engines). */
export const fingerprint = (poses: ReadonlyArray<number>): string => {
  const view = new DataView(new ArrayBuffer(8))
  let hash = 0x811c9dc5
  for (const value of poses) {
    view.setFloat64(0, value)
    for (let i = 0; i < 8; i++) hash = Math.imul(hash ^ view.getUint8(i), 0x01000193) >>> 0
  }
  return `${poses.length / 7} poses ${hash.toString(16).padStart(8, "0")}`
}
