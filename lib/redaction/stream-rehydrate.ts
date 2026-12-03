// Stream-aware rehydrator. A placeholder can split across deltas, so hold
// back any suffix that might start one until it closes or is ruled out.

import type { MaskContext } from "./mask";

const OPEN = "«";
const CLOSE = "»";

export class StreamRehydrator {
  private buffer = "";
  constructor(private ctx: MaskContext) {}

  // Feed one delta; returns rehydrated text that is safe to forward.
  push(delta: string): string {
    if (!delta) return "";
    this.buffer += delta;
    return this.drain(/* final */ false);
  }

  // End of stream: a still-open candidate is a malformed model token, not
  // secret material, so it is emitted as-is.
  flush(): string {
    return this.drain(/* final */ true);
  }

  private drain(final: boolean): string {
    let out = "";
    while (this.buffer.length > 0) {
      const openIdx = this.buffer.indexOf(OPEN);
      if (openIdx === -1) {
        out += this.ctx.rehydrate(this.buffer);
        this.buffer = "";
        break;
      }
      if (openIdx > 0) {
        out += this.ctx.rehydrate(this.buffer.slice(0, openIdx));
        this.buffer = this.buffer.slice(openIdx);
      }
      const closeIdx = this.buffer.indexOf(CLOSE);
      if (closeIdx === -1) {
        // Open with no close yet — hold the whole buffer.
        if (final) {
          out += this.buffer;
          this.buffer = "";
        }
        break;
      }
      // Emit through the close character; rehydrate handles substitution.
      const candidate = this.buffer.slice(0, closeIdx + 1);
      out += this.ctx.rehydrate(candidate);
      this.buffer = this.buffer.slice(closeIdx + 1);
    }
    return out;
  }
}
