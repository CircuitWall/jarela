import type { MaskContext } from "./mask";

const OPEN = "«";
const CLOSE = "»";

export class StreamRehydrator {
  private buffer = "";
  constructor(private ctx: MaskContext) {}

  push(delta: string): string {
    if (!delta) return "";
    this.buffer += delta;
    return this.drain(/* final */ false);
  }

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
        if (final) {
          out += this.buffer;
          this.buffer = "";
        }
        break;
      }
      const candidate = this.buffer.slice(0, closeIdx + 1);
      out += this.ctx.rehydrate(candidate);
      this.buffer = this.buffer.slice(closeIdx + 1);
    }
    return out;
  }
}
